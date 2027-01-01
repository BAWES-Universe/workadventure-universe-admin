"use client";

// The People page: who a limit stopped, who is waiting for an answer, and one person's limits with "Give extra" and "Say no".

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Gift,
  ReceiptText,
  Search,
  SlidersHorizontal,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/choice";
import { Input } from "@/components/ui/input";
import { useToast } from "@/components/ui/toast";
import { cn } from "@/lib/utils";
import { useReplacePage } from "@/app/admin/orbit-frame-context";
import { LoadError, LoadingRows, PageHeader } from "../components/ds";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { WokaAvatar } from "../components/profile-card";
import { ExceptionSheet } from "../ai-providers/grants/grants-sheets";
import { sendJson } from "../ai-providers/grants/grants-parts";
import type { ExceptionView, GrantsOverview } from "@/lib/grants-view";
import {
  STOP_WORDS,
  STOP_WORDS_AR,
  giveKindOf,
  type PeopleList,
  type PeopleTab,
  type PersonDetail,
  type PersonRow,
} from "@/lib/people-overview-view";
import { useAdminLanguage } from "../use-admin-language";
import { GiveExtra } from "./give-extra";
import { saveProblem, askedWords, dayWords, endDayWords, momentWords } from "./words";

const card = "rounded-[18px] border bg-card";

/** One limit's bar: how much of it is used, "All used" at the end. */
function Bar({ label, used }: { label: string; used: number | null }) {
  const { ar } = useAdminLanguage();
  if (used === null) return null;
  const all = used >= 1;
  const percent = all ? 100 : Math.floor(used * 100);
  return (
    <div className="grid gap-1.5" data-testid="people-bar">
      <div className="flex justify-between gap-3 text-sm">
        <span>{label}</span>
        <span className="text-muted-foreground">
          {all ? (ar ? "استُخدم بالكامل" : "All used") : `${percent}%`}
        </span>
      </div>
      <div
        className="h-1.5 overflow-hidden rounded-full bg-muted"
        role="progressbar"
        aria-label={label}
        aria-valuenow={percent}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <div
          className={cn(
            "h-full rounded-full",
            all ? "bg-orange-400" : "bg-gradient-to-r from-violet-600 to-blue-500",
          )}
          style={{ width: `${percent}%` }}
        />
      </div>
    </div>
  );
}

function Row({
  ar,
  person,
  selected,
  onOpen,
}: {
  ar: boolean;
  person: PersonRow;
  selected: boolean;
  onOpen: () => void;
}) {
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        aria-current={selected || undefined}
        className={cn(
          "grid w-full grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 rounded-[14px] px-3 py-3 text-start sm:flex",
          selected && "bg-primary/15",
        )}
        data-testid="people-row"
      >
        <WokaAvatar layers={person.woka} name={person.name} size={48} round />
        <span className="min-w-0 flex-1">
          <span className="block truncate font-semibold">{person.name}</span>
          {person.stop && (
            <span className="block text-sm text-muted-foreground">
              {(ar ? STOP_WORDS_AR : STOP_WORDS)[person.stop.kind]}
            </span>
          )}
        </span>
        <span className="col-start-2 row-start-2 grid shrink-0 justify-items-start gap-0.5 text-sm text-muted-foreground sm:justify-items-end">
          {person.askedAt ? (
            <>
              <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-xs font-semibold text-amber-500">
                {ar ? "بانتظارك" : "Waiting for you"}
              </span>
              <span>{askedWords(person.askedAt, undefined, ar)}</span>
            </>
          ) : (
            <>
              {person.stop && <span>{momentWords(person.stop.at, undefined, ar)}</span>}
              {person.extraUntil && (
                <span>{ar ? "لديه إضافة حتى" : "Has extra until"} {endDayWords(person.extraUntil, ar)}</span>
              )}
            </>
          )}
        </span>
        <ChevronRight
          className="col-start-3 row-span-2 row-start-1 h-4 w-4 shrink-0 text-muted-foreground rtl:rotate-180"
          aria-hidden="true"
        />
      </button>
    </li>
  );
}

const actionRow =
  "flex min-h-12 w-full items-center gap-3 border-t text-start font-medium";

function Panel({
  person,
  onGive,
  onChanged,
}: {
  person: PersonDetail;
  onGive: () => void;
  onChanged: () => void;
}) {
  const { ar, lang, dir } = useAdminLanguage();
  const { addToast } = useToast();
  const [saying, setSaying] = useState(false);
  const [showGiven, setShowGiven] = useState(false);
  const [ending, setEnding] = useState(false);
  // The extra that "End it now" was tapped on: asked about once before anything is taken back
  const [endAsked, setEndAsked] = useState<PersonDetail["given"][number] | null>(null);
  const [exception, setException] = useState<{
    editing: ExceptionView | null;
  } | null>(null);
  const first = person.name.split(/\s+/)[0];
  const profile = `/admin/users/${encodeURIComponent(person.id)}`;

  async function sayNo() {
    setSaying(true);
    const result = await sendJson(
      `/api/admin/people/${encodeURIComponent(person.id)}/say-no`,
      "POST",
      { ask: person.askId },
    );
    setSaying(false);
    if (!result.ok)
      return addToast({
        description: saveProblem(result.error, ar),
        variant: "error",
      });
    onChanged();
  }

  async function endExtra(key: string) {
    setEnding(true);
    const result = await sendJson(`/api/admin/people/${encodeURIComponent(person.id)}/extra`, "DELETE", { key });
    setEnding(false);
    if (!result.ok)
      return addToast({
        description: saveProblem(result.error, ar),
        variant: "error",
      });
    addToast({ description: ar ? "انتهت الإضافة. ما استُخدم منها يبقى محسوبًا." : "Ended. What was already used stays used.", variant: "success", duration: 3000 });
    onChanged();
  }

  // The person's own standing rule, if they have one, is changed rather than a second one added
  async function changeLimits() {
    const result = await sendJson("/api/admin/grants", "GET");
    if (!result.ok)
      return addToast({
        description: ar ? "تعذّر فتح حدود الاستخدام." : result.error ?? "Couldn’t open their limits.",
        variant: "error",
      });
    const own = (result.data as unknown as GrantsOverview).exceptions.find(
      (rule) =>
        rule.audience.kind === "people" &&
        rule.audience.people.length === 1 &&
        rule.audience.people[0].id === person.id,
    );
    setException({ editing: own ?? null });
  }

  return (
    <div
      className={cn(card, "grid content-start gap-4 p-5")}
      data-testid="people-panel"
    >
      <div className="flex items-center gap-3">
        <WokaAvatar layers={person.woka} name={person.name} size={56} round />
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-xl font-bold">{person.name}</h2>
          <p className="text-sm text-muted-foreground">
            {ar ? `تاريخ الانضمام ${dayWords(person.joined, true)}. عدد وحدات بريك ${person.bricks}` : `Joined ${dayWords(person.joined)}. ${person.bricks} ${person.bricks === 1 ? "Brick" : "Bricks"}`}
          </p>
        </div>
        <Button asChild variant="outline" className="h-11 px-4">
          <Link href={profile}>{ar ? "الملف الشخصي" : "Profile"}</Link>
        </Button>
      </div>
      {person.stop && (
        <div
          className="rounded-[14px] bg-amber-500/10 px-4 py-3"
          data-testid="people-stop"
        >
          <p className="font-semibold">{(ar ? STOP_WORDS_AR : STOP_WORDS)[person.stop.kind]}</p>
          <p className="text-sm text-muted-foreground">
            {momentWords(person.stop.at, undefined, ar)}
            {person.stop.kind === "computer" &&
              (ar ? ". يستأنف العمل المتوقف تلقائيًا عند منح المزيد، وبعض المهام تسأل الشخص أولًا." : ". Work that stopped goes on by itself if you give more. Some jobs ask the person first.")}
            {(person.stop.kind === "apps_shared" || person.stop.kind === "voice_shared") &&
              (ar ? ". ارفع الحدّ من صفحة الحدود فهو مشترك بين الجميع." : ". Raise it on the Limits page: it is shared by everyone.")}
          </p>
        </div>
      )}
      <div className="grid grid-cols-[repeat(auto-fit,minmax(9rem,1fr))] gap-2">
        {giveKindOf(person.stop?.kind ?? null) !== null && (
          <Button className="h-12" onClick={onGive}>
            {ar ? "منح المزيد" : "Give extra"}
          </Button>
        )}
        {person.askedAt && (
          <Button
            variant="outline"
            className="h-12"
            onClick={sayNo}
            disabled={saying}
          >
            {ar ? "رفض الطلب" : "Say no"}
          </Button>
        )}
      </div>
      <div className="grid gap-3">
        <Bar label={ar ? "ردود الذكاء الاصطناعي" : "AI replies"} used={person.used.replies} />
        <Bar label={ar ? "وقت الكمبيوتر" : "Computer time"} used={person.used.computer} />
        <Bar label={ar ? "الملفات" : "Files"} used={person.used.files} />
        <Bar label={ar ? "استخدام التطبيقات" : "App uses"} used={person.used.apps} />
      </div>
      <div className="grid">
        <button type="button" className={actionRow} onClick={changeLimits}>
          <SlidersHorizontal
            className="h-4 w-4 text-primary"
            aria-hidden="true"
          />
          <span className="flex-1">{ar ? `تغيير حدود ${first}` : `Change ${first}’s limits`}</span>
          <ChevronRight
            className="h-4 w-4 text-muted-foreground rtl:rotate-180"
            aria-hidden="true"
          />
        </button>
        <button
          type="button"
          className={actionRow}
          onClick={() => setShowGiven((open) => !open)}
          aria-expanded={showGiven}
          disabled={person.given.length === 0}
        >
          <Gift className="h-4 w-4 text-primary" aria-hidden="true" />
          <span className="flex-1">
            {person.given.length === 0
              ? (ar ? "لم تُمنح أي إضافة بعد" : "No extra given yet")
              : ar ? `عدد الإضافات الممنوحة ${person.given.length}` : `Extra given, ${person.given.length} ${person.given.length === 1 ? "time" : "times"}`}
          </span>
          {person.given.length > 0 && (
            <ChevronDown
              className={cn(
                "h-4 w-4 text-muted-foreground",
                showGiven && "rotate-180",
              )}
              aria-hidden="true"
            />
          )}
        </button>
        {showGiven && (
          <ul className="grid gap-1 pb-3 text-sm text-muted-foreground">
            {person.given.map((extra, index) => (
              <li key={extra.endKey ?? index} className="flex items-center justify-between gap-3">
                <span>
                  {ar ? extra.wordsAr ?? extra.words : extra.words}
                  {extra.until && (ar ? `، حتى ${endDayWords(extra.until, true)}` : `, until ${endDayWords(extra.until)}`)}
                </span>
                {extra.endKey && (
                  <Button variant="outline" className="h-9 shrink-0 px-3" disabled={ending} onClick={() => setEndAsked(extra)}>
                    {ar ? "إنهاء الآن" : "End it now"}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
        <Link className={actionRow} href={profile}>
          <ReceiptText className="h-4 w-4 text-primary" aria-hidden="true" />
          <span className="flex-1">{ar ? "الفوترة والمفاتيح الخاصة" : "Billing and own keys"}</span>
          <ChevronRight
            className="h-4 w-4 text-muted-foreground rtl:rotate-180"
            aria-hidden="true"
          />
        </Link>
      </div>
      <AlertDialog open={endAsked !== null} onOpenChange={(next) => !next && setEndAsked(null)}>
        <AlertDialogContent lang={lang} dir={dir} className="w-[calc(100%-2rem)] rounded-[22px]">
          <AlertDialogHeader className="text-start">
            <AlertDialogTitle>{ar ? `إنهاء إضافة ${first} الآن؟` : `End ${first}’s extra now?`}</AlertDialogTitle>
            <AlertDialogDescription>
              {ar
                ? `يحتفظ ${first} بما استُخدم. ينتهي الباقي من الإضافة (${endAsked?.wordsAr ?? endAsked?.words}) اليوم${endAsked?.until ? ` بدلًا من ${endDayWords(endAsked.until, true)}` : ""}.`
                : `${first} keeps what is already used. The rest of the ${endAsked?.words} goes away today${endAsked?.until ? ` instead of ${endDayWords(endAsked.until)}` : ""}.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="flex-row gap-3 sm:space-x-0">
            <AlertDialogCancel className="mt-0 h-11 flex-1 rounded-full">{ar ? "الإبقاء عليها" : "Keep it"}</AlertDialogCancel>
            <AlertDialogAction className="h-11 flex-1 rounded-full" onClick={() => endExtra(endAsked?.endKey as string)}>
              {ar ? "إنهاء الآن" : "End it now"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <ExceptionSheet
        open={exception !== null}
        editing={exception?.editing ?? null}
        forPerson={{ id: person.id, name: person.name, woka: person.woka }}
        onClose={() => setException(null)}
        onSaved={() => {
          setException(null);
          onChanged();
        }}
      />
    </div>
  );
}

export default function PeoplePage() {
  const { ar, lang, dir } = useAdminLanguage();
  const replace = useReplacePage();
  const [tab, setTab] = useState<PeopleTab>("stopped");
  const [search, setSearch] = useState("");
  const [list, setList] = useState<PeopleList | null>(null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [person, setPerson] = useState<PersonDetail | null>(null);
  const [personFailed, setPersonFailed] = useState(false);
  const [giving, setGiving] = useState(false);
  // Which "Give extra" form is on screen, counted: a gift that finishes after its form was left must not close the one opened since
  const [form, setForm] = useState(0);
  const formNow = useRef(0);
  // Who is open now, for an answer or a finished action that began while someone else was
  const openNow = useRef<string | null>(null);
  // Only the answer to the newest search is shown
  const asked = useRef(0);
  const askedPerson = useRef(0);

  const readList = useCallback(async () => {
    const turn = ++asked.current;
    const result = await sendJson(
      `/api/admin/people?tab=${tab}&q=${encodeURIComponent(search)}`,
      "GET",
    );
    return { turn, result };
  }, [tab, search]);

  const showList = useCallback(
    ({ turn, result }: Awaited<ReturnType<typeof readList>>) => {
      if (turn !== asked.current) return;
      if (result.status === 401) return replace("/admin/login");
      if (result.status === 403) return replace("/admin");
      setFailed(!result.ok);
      if (result.ok) setList(result.data as unknown as PeopleList);
    },
    [replace],
  );

  useEffect(() => {
    readList().then(showList);
  }, [readList, showList]);

  const readPerson = useCallback(async (id: string) => {
    const turn = ++askedPerson.current;
    setPersonFailed(false);
    const result = await sendJson(
      `/api/admin/people/${encodeURIComponent(id)}`,
      "GET",
    );
    if (turn !== askedPerson.current || id !== openNow.current) return;
    setPersonFailed(!result.ok);
    setPerson(result.ok ? (result.data as unknown as PersonDetail) : null);
  }, []);

  function show(id: string) {
    openNow.current = id;
    setOpen(id);
    setPerson(null);
    readPerson(id);
  }

  // The list as it is filtered now: an action sent before the search or tab changed must not put the old list back
  const listNow = useRef(readList);
  useEffect(() => {
    listNow.current = readList;
  }, [readList]);

  const changed = () => {
    listNow.current().then(showList);
    if (openNow.current) readPerson(openNow.current);
  };

  const kind = giveKindOf(person?.stop?.kind ?? null);
  if (giving && person && kind !== null) {
    return (
      <div lang={lang} dir={dir} className="mx-auto grid w-full max-w-xl gap-4">
        <Button
          variant="outline"
          className="h-11 justify-self-start px-4"
          onClick={() => setGiving(false)}
        >
          <ChevronLeft
            className="me-1 h-4 w-4 rtl:rotate-180"
            aria-hidden="true"
          />
          {ar ? "الأشخاص" : "People"}
        </Button>
        <GiveExtra
          key={form}
          person={person}
          kind={kind}
          onGiven={() => {
            if (formNow.current === form) setGiving(false);
            changed();
          }}
        />
      </div>
    );
  }

  const stopped = list?.counts.thisWeek ?? 0;
  return (
    <div lang={lang} dir={dir} className="grid grid-cols-1 gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <PageHeader
          kind="people"
          title={ar ? "الأشخاص" : "People"}
          context={
            list
              ? stopped === 0
                ? (ar ? "لم يتوقف أحد بسبب حدود الاستخدام هذا الأسبوع" : "Nobody was stopped by a limit this week")
                : ar ? `عدد من توقفوا بسبب حدود الاستخدام هذا الأسبوع ${stopped}` : `${stopped} ${stopped === 1 ? "was" : "were"} stopped by a limit this week`
              : undefined
          }
        />
        <div className="relative w-full sm:w-72">
          <Search
            className="pointer-events-none absolute top-1/2 start-3 h-4 w-4 -translate-y-1/2 text-muted-foreground"
            aria-hidden="true"
          />
          <Input
            className="h-11 ps-9"
            type="search"
            aria-label={ar ? "الاسم أو البريد الإلكتروني" : "Name or email"}
            placeholder={ar ? "الاسم أو البريد الإلكتروني" : "Name or email"}
            value={search}
            onChange={(event) => {
              setSearch(event.target.value);
              // A name is looked for among everyone, not only the tab that happens to be open
              if (event.target.value && tab !== "everyone") setTab("everyone");
            }}
          />
        </div>
      </div>
      <div className="w-full sm:w-fit">
        <Segmented<PeopleTab>
          aria-label={ar ? "عرض الأشخاص" : "Which people"}
          value={tab}
          onChange={(next) => {
            setTab(next);
            setList(null);
          }}
          options={[
            {
              value: "stopped",
              label: (ar ? "بلغوا الحدّ" : "Stopped by a limit") + (list ? ` ${list.counts.stopped}` : ""),
            },
            {
              value: "extra",
              label: (ar ? "لديهم إضافة" : "Has extra") + (list ? ` ${list.counts.extra}` : ""),
            },
            { value: "everyone", label: ar ? "الجميع" : "Everyone" },
          ]}
        />
      </div>
      {failed && (
        <LoadError
          label={ar ? "الأشخاص" : "people"}
          retry={() => readList().then(showList)}
        />
      )}
      {!failed && !list && <LoadingRows label={ar ? "الأشخاص" : "people"} rows={3} />}
      {list && (
        <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,24rem)]">
          <div className={cn(card, "p-2", open && "hidden lg:block")}>
            {list.people.length === 0 ? (
              <p className="p-4 text-sm text-muted-foreground">
                {search
                  ? (ar ? "لا أحد بهذا الاسم أو البريد الإلكتروني." : "Nobody by that name or email.")
                  : tab === "stopped"
                    ? (ar ? "لم يتوقف أحد." : "Nobody was stopped.")
                    : tab === "extra"
                      ? (ar ? "لا أحد لديه إضافة الآن." : "Nobody has extra now.")
                      : (ar ? "لا أحد بعد." : "Nobody yet.")}
              </p>
            ) : (
              <ul className="grid gap-1">
                {list.people.map((row) => (
                  <Row
                    ar={ar}
                    key={row.id}
                    person={row}
                    selected={row.id === open}
                    onOpen={() => show(row.id)}
                  />
                ))}
              </ul>
            )}
            {list.more && (
              <p className="p-3 text-sm text-muted-foreground">
                {ar ? "ابحث للعثور على شخص آخر." : "Search to find someone else."}
              </p>
            )}
          </div>
          {open && (
            <div className="grid gap-3">
              <Button
                variant="ghost"
                className="h-11 justify-self-start px-3 lg:hidden"
                onClick={() => {
                  openNow.current = null;
                  setOpen(null);
                }}
              >
                <ChevronLeft
                  className="me-1 h-4 w-4 rtl:rotate-180"
                  aria-hidden="true"
                />
                {ar ? "كل الأشخاص" : "All people"}
              </Button>
              {person ? (
                <Panel
                  key={person.id}
                  person={person}
                  onGive={() => {
                    formNow.current += 1;
                    setForm(formNow.current);
                    setGiving(true);
                  }}
                  onChanged={changed}
                />
              ) : personFailed ? (
                <LoadError label={ar ? "بيانات هذا الشخص" : "this person"} retry={() => readPerson(open)} />
              ) : (
                <LoadingRows label={ar ? "بيانات هذا الشخص" : "this person"} rows={2} />
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
